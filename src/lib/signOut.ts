/**
 * Ending this browser's session at the signer, when the signer may not answer.
 *
 * The signer's session cookie is HttpOnly: only the signer can remove it. If it
 * hangs or fails, the cookie survives and every Cloistr app would silently sign
 * the user back in on the next page load. So before asking, a "signed out"
 * cookie is set beside the shared session cookies. While it is there no app
 * restores a session by itself, and every page load asks the signer again.
 *
 * It goes in two cases only: the signer confirms the old session is gone, or a
 * sign-in has replaced that session (password, passkey, Lightning). Signing in
 * with an extension or a bunker does neither.
 */
import { forgetPairing } from './bunkerPairing.js';
import {
  clearSharedSession,
  clearSignedOut,
  getSharedSession,
  isSignedOut,
  markSignedOut,
  noteSignOut,
  signedOutAt,
  type SharedSession,
} from './session.js';

/** How long a sign-out waits for the signer. The request itself carries on. */
export const SIGN_OUT_LIMIT_MS = 5_000;

const NOTICE_ID = 'cloistr-signout-notice';
/** Keeps the notice across the navigation many apps do on sign-out. */
const NOTICE_KEY = 'cloistr:signout:notice';
/** A sign-out the signer had not answered yet when this page was left. */
const ASKED_KEY = 'cloistr:signout:asked';
/** A sign-out by name (see Named) that the signer has not answered. */
const NAMED_KEY = 'cloistr:signout:named';

const pending = new Set<AbortController>();
let endedByCaller = false;
let signOuts = 0;
let signIns = 0;
let retrying: Promise<boolean> | null = null;
const signOutListeners = new Set<() => void>();

/** How often the user has signed out on this page. */
export const signOutCount = (): number => signOuts;

/** Call `fn` the moment the user signs out. Returns the unsubscribe function. */
export function onSignOut(fn: () => void): () => void {
  signOutListeners.add(fn);
  return () => { signOutListeners.delete(fn); };
}

/** Storage can be blocked, and cookie names need a config. Neither may stop a sign-out. */
function quietly<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function removeNotice(): void {
  if (typeof document !== 'undefined') document.getElementById(NOTICE_ID)?.remove();
}

function hideNotice(): void {
  for (const key of [NOTICE_KEY, ASKED_KEY, NAMED_KEY]) quietly(() => sessionStorage.removeItem(key));
  removeNotice();
}

/** Built outside React: signing out unmounts the menu that was clicked and often the whole page. */
function drawNotice(message: string, onDismiss: () => void, tryAgain?: () => Promise<unknown>): void {
  if (typeof document === 'undefined' || !document.body || document.getElementById(NOTICE_ID)) return;

  const notice = document.createElement('div');
  notice.id = NOTICE_ID;
  notice.className = 'cloistr-signout-notice';
  notice.setAttribute('role', 'alert');

  const text = document.createElement('p');
  text.textContent = message;

  const button = (label: string, onClick: (b: HTMLButtonElement) => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cloistr-btn cloistr-btn-secondary';
    b.textContent = label;
    b.addEventListener('click', () => onClick(b));
    return b;
  };
  notice.append(text);
  if (tryAgain) {
    notice.append(button('Try again', (b) => {
      b.disabled = true;
      void tryAgain().finally(() => { b.disabled = false; });
    }));
  }
  notice.append(button('Dismiss', onDismiss));
  document.body.appendChild(notice);
}

const NOT_CONFIRMED =
  'You are signed out of this app, but the sign-in service did not confirm it. ' +
  'Other apps or devices may still be signed in.';
const ANOTHER_ACCOUNT =
  'You are signed out of this app. Other Cloistr apps in this browser are still signed in ' +
  'with another account. If it is yours, sign out there too.';

/** Tell the user what is not known. */
function showNotice(signerUrl: string, account?: string, ownKeys?: readonly string[]): void {
  quietly(() => sessionStorage.setItem(NOTICE_KEY, signerUrl));
  drawNotice(NOT_CONFIRMED, hideNotice, () =>
    // After a page load nobody knows whose sign-out this was. Someone signed in
    // now has done so since, and is left alone.
    account || !quietly(getSharedSession)
      ? endSignerSession(signerUrl, account, ownKeys)
      : retrySignOut(signerUrl));
}

/** Show the notice again after a page load, until it is dismissed or settled. */
export function resumeSignOutNotice(): void {
  const signerUrl = quietly(() => sessionStorage.getItem(NOTICE_KEY));
  if (!signerUrl) return;
  if (quietly(isSignedOut)) showNotice(signerUrl);
  else hideNotice();
}

/**
 * On every page load: show a notice that is still due, and ask the signer again
 * about a sign-out it never confirmed. Many apps change page on sign-out, before
 * the signer has answered; then this page says so if it still does not.
 */
export async function resumeSignOut(signerUrl: string): Promise<void> {
  const named = readNamed();
  if (named) {
    // Left before the answer: say nothing until the signer has had its time.
    if (named.told) showNamedNotice(named);
    const answered = await withinLimit(askByName(named));
    if (!answered && !named.told && readNamed()) showNamedNotice(named);
    return;
  }
  resumeSignOutNotice();
  const leftWaiting = quietly(() => sessionStorage.getItem(ASKED_KEY));
  const signInsBefore = signIns;
  const confirmed = await retrySignOut(signerUrl);
  if (!leftWaiting) return;
  quietly(() => sessionStorage.removeItem(ASKED_KEY));
  if (!confirmed && signIns === signInsBefore) showNotice(signerUrl);
}

/** True while the signer has not confirmed a sign-out in this browser. */
export const signOutUnconfirmed = (): boolean => quietly(isSignedOut) ?? false;

/**
 * Send the sign-out. Touches nothing of whoever is signed in now. No app token
 * is sent: the signer knows the session by its own cookie, and would look at an
 * Authorization header first.
 *
 * `account`: end the session only if it is this pubkey's account's. In the
 * address, not in a header: a header would make the browser ask permission
 * first, and that can be lost while the page is closing.
 *
 * 'ended': the signer says it was this account's session that it ended. 'done':
 * nothing is left to end, but whose session it was is not said. An older signer
 * does not look at `account`: it ends whoever's session it is and names nobody.
 */
async function askSigner(
  signerUrl: string,
  controller: AbortController,
  account?: string,
): Promise<'ended' | 'done' | false> {
  pending.add(controller);
  try {
    const whose = account ? `?account=${encodeURIComponent(account)}` : '';
    const res = await fetch(`${signerUrl}/api/v1/users/session/logout${whose}`, {
      method: 'POST',
      credentials: 'include',
      // Let it finish if the page closes.
      keepalive: true,
      signal: controller.signal,
    });
    const body = account
      ? ((await res.json().catch(() => null)) as { code?: unknown; account?: unknown } | null)
      : null;
    // The session is someone else's now, so this person's is gone already.
    const replaced = res.status === 409 && body?.code === 'account_mismatch';
    if (!(res.ok || replaced) || controller.signal.aborted) return false;
    quietly(clearSignedOut);
    hideNotice();
    return res.ok && !!account && body?.account === account ? 'ended' : 'done';
  } catch {
    return false;
  } finally {
    pending.delete(controller);
  }
}

/**
 * Is this browser signed in as somebody other than `account`? `ownKeys`: the
 * keys the page knows as this person's, any of which may be the active one.
 */
export function someoneElseSignedIn(account?: string | null, ownKeys: readonly string[] = []): boolean {
  const shared = quietly(() => getSharedSession()?.pubkey);
  return !!account && !!shared && shared !== account && !ownKeys.includes(shared);
}

/**
 * A sign-out while the browser is signed in with a key that this page does not
 * know as the person's. It may be somebody else's, so the signer is told whose
 * session to end, and nothing else is touched before it has said that it was.
 * Kept until it is answered: without a mark in the shared cookies nothing else
 * would remember it after a reload.
 */
interface Named {
  signerUrl: string;
  account: string;
  /** The browser's session at the time. */
  shared: Pick<SharedSession, 'pubkey' | 'method' | 'bunkerUrl'>;
  /** signedOutAt() at the time. */
  stamp: number;
  /** The person has seen the notice, or has dismissed it. */
  told?: 'shown' | 'dismissed';
}

/** Null too once anyone has signed out or in since: then it no longer applies. */
function readNamed(): Named | null {
  const named = quietly(() => JSON.parse(sessionStorage.getItem(NAMED_KEY) ?? 'null') as Named | null);
  if (!named?.account || !named.signerUrl || !named.shared) return null;
  if (stillThatSession(named)) return named;
  quietly(() => sessionStorage.removeItem(NAMED_KEY));
  return null;
}

const stillThatSession = (named: Named): boolean =>
  quietly(() => getSharedSession()?.pubkey) === named.shared.pubkey && signedOutAt() === named.stamp;

const keepNamed = (named: Named) => quietly(() => sessionStorage.setItem(NAMED_KEY, JSON.stringify(named)));

function showNamedNotice(named: Named): void {
  if (named.told === 'dismissed') return;
  keepNamed({ ...named, told: 'shown' });
  drawNotice(
    NOT_CONFIRMED,
    () => {
      if (readNamed()) keepNamed({ ...named, told: 'dismissed' });
      removeNotice();
    },
    async () => {
      // Someone has signed out or in since: that has settled it.
      if (stillThatSession(named)) await askByName(named);
      else hideNotice();
    },
  );
}

/** False at the limit. Not cancelled then: a slow signer may still do it. */
async function withinLimit(asked: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), SIGN_OUT_LIMIT_MS);
  });
  try {
    return await Promise.race([asked, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** True once the signer has answered. */
async function askByName(named: Named): Promise<boolean> {
  const answer = await askSigner(named.signerUrl, new AbortController(), named.account);
  // It was this person's session, so the browser was signed in with another key
  // of theirs. Unless that one rests on an extension or a bunker: that is not the
  // signer's to end, and whose it is only the person can tell.
  if (answer === 'ended' && stillThatSession(named)) {
    if (named.shared.method === 'nip46' && !named.shared.bunkerUrl) {
      quietly(noteSignOut);
      quietly(clearSharedSession);
      forgetPairing();
    } else {
      drawNotice(ANOTHER_ACCOUNT, removeNotice);
    }
  }
  return !!answer;
}

/**
 * Ask the signer to end this browser's session. Resolves within
 * SIGN_OUT_LIMIT_MS and never rejects: true if the signer confirmed. Otherwise
 * the user has been told, and a confirmation that still arrives is honoured.
 * The caller signs out locally whatever the answer.
 *
 * `account`: the pubkey this page shows. `ownKeys`: this person's keys, as far as
 * the page knows them. If the browser is signed in with any other key by now, it
 * may be somebody else's: the signer is told whose session to end, the shared
 * session stays, and no other tab signs out unless the signer says that it was
 * this person's. Otherwise it ends the session whosever it is: someone who signed
 * in with an extension or their own signer can have one too.
 */
export async function endSignerSession(
  signerUrl: string,
  account?: string | null,
  ownKeys: readonly string[] = [],
): Promise<boolean> {
  const shared = quietly(getSharedSession);
  const named: Named | null = account && shared && someoneElseSignedIn(account, ownKeys)
    ? { signerUrl, account, shared, stamp: signedOutAt() }
    : null;
  signOuts += 1;
  const signInsBefore = signIns;
  if (named) {
    keepNamed(named);
  } else {
    quietly(noteSignOut);
    quietly(markSignedOut);
  }
  const marked = !named && signOutUnconfirmed();
  if (!named) {
    quietly(clearSharedSession);
    forgetPairing();
    quietly(() => sessionStorage.setItem(ASKED_KEY, '1'));
  }
  for (const fn of signOutListeners) quietly(fn);

  const asked = named ? askByName(named) : askSigner(signerUrl, new AbortController()).then(Boolean);
  const confirmed = await withinLimit(asked);
  quietly(() => sessionStorage.removeItem(ASKED_KEY));
  // After a newer sign-in the notice no longer applies.
  // Confirmed in the meantime by another request: nothing to report either.
  const settledElsewhere = marked && !signOutUnconfirmed();
  if (!confirmed && !settledElsewhere && signIns === signInsBefore) {
    if (named) showNamedNotice(named);
    else showNotice(signerUrl, account ?? undefined, ownKeys);
  }
  return confirmed;
}

/**
 * Ask again about a sign-out the signer never confirmed. Silent, and leaves the
 * current user alone. True if nothing is left unconfirmed. Given up at the
 * limit, so it cannot answer long after, over a newer sign-in in another tab.
 */
export function retrySignOut(signerUrl: string): Promise<boolean> {
  if (!signOutUnconfirmed()) return Promise.resolve(true);
  if (retrying) return retrying;
  quietly(markSignedOut); // some browsers drop script-set cookies after a week
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIGN_OUT_LIMIT_MS);
  // A signer that ignores the abort must not hold the caller either.
  const aborted = new Promise<false>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(false));
  });
  retrying = Promise.race([askSigner(signerUrl, controller).then(Boolean), aborted]).finally(() => {
    clearTimeout(timer);
    retrying = null;
  });
  return retrying;
}

/**
 * Credentials are about to be sent to the signer. Drop any sign-out still
 * waiting: a late answer would remove the NEW session's cookie.
 */
export function dropPendingSignOuts(): void {
  for (const controller of pending) controller.abort();
  pending.clear();
}

/** The signer accepted credentials: its old session in this browser is replaced. */
export function signerSessionReplaced(): void {
  signIns += 1;
  dropPendingSignOuts();
  quietly(clearSignedOut);
  hideNotice();
}

/**
 * A sign-in that does not use the signer's session: an extension or a bunker. An
 * unconfirmed sign-out stays unconfirmed, so ask the signer again.
 */
export function signedInWithoutSignerSession(signerUrl: string): void {
  signIns += 1;
  hideNotice();
  void retrySignOut(signerUrl);
}

/**
 * Run an app's own sign-out after endSignerSession, so that a provider's
 * logout() called from it does not ask the signer a second time.
 */
export function runLocalSignOut(signOut: () => unknown): void {
  endedByCaller = true;
  try {
    signOut();
  } finally {
    endedByCaller = false;
  }
}

export const signerAlreadyAsked = (): boolean => endedByCaller;
