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
  noteSignedOutKey,
  signedOutAt,
  signedOutKey,
  type IsSignedOutKey,
  type SharedSession,
} from './session.js';
import { fetchSignerKeysIfSignedIn, signerSessionPubkey } from './signerReauth.js';

/** How long a sign-out waits for the signer. The request itself carries on. */
export const SIGN_OUT_LIMIT_MS = 5_000;

const NOTICE_ID = 'cloistr-signout-notice';
/** Keeps the notice across the navigation many apps do on sign-out. */
const NOTICE_KEY = 'cloistr:signout:notice';
/** A sign-out the signer had not answered yet when this page was left. */
const ASKED_KEY = 'cloistr:signout:asked';
/** A sign-out by name (see Named) that the signer has not answered. */
const NAMED_KEY = 'cloistr:signout:named';
/** The keys of the person whose sign-out the signer has not confirmed. */
const KEYS_KEY = 'cloistr:signout:keys';

/** A sign-out this recent is what brought the person to the page. */
const JUST_NOW_MS = 30_000;

/** How long a sign-in waits for a sign-out under way. */
export const SIGN_IN_WAIT_MS = 8_000;

/**
 * A sign-out the signer has not answered. Never aborted: the signer may have
 * acted on it already, and its answer would still take away the session cookie,
 * also that of a sign-in made in between.
 */
interface Asked {
  at: number;
  /** A sign-in has replaced the session, or the caller has given up: the answer changes nothing here. */
  ignored: boolean;
}
const pending = new Set<Asked>();
/** signedOutAt() after this page's last sign-out: a later one is another tab's. */
let stampedHere = 0;
let endedByCaller = false;
let signOuts = 0;
let signIns = 0;
let retrying: Promise<Answer> | null = null;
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
  for (const key of [NOTICE_KEY, ASKED_KEY, NAMED_KEY, KEYS_KEY]) quietly(() => sessionStorage.removeItem(key));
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
  drawNotice(
    NOT_CONFIRMED,
    () => {
      quietly(() => sessionStorage.removeItem(NOTICE_KEY));
      removeNotice();
    },
    async () => {
      if (account) await endSignerSession(signerUrl, account, ownKeys);
      // After a page load. Someone signed in now has done so since, and is left alone.
      else if (await retrySignOut(signerUrl)) hideNotice();
    },
  );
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
  // On sign-out some apps send people to another Cloistr address. That page has
  // nothing of this tab's to go by, only when the shared mark was made.
  const justNow = () => Math.abs(Date.now() - (quietly(signedOutAt) ?? 0)) < JUST_NOW_MS;
  const arrived = !leftWaiting && !quietly(() => sessionStorage.getItem(KEYS_KEY)) && signOutUnconfirmed() && justNow();
  const answer = await askAgain(signerUrl, unconfirmedKeys());
  if (!leftWaiting && !arrived) return;
  quietly(() => sessionStorage.removeItem(ASKED_KEY));
  if (signIns !== signInsBefore) return;
  if (!answer) showNotice(signerUrl);
  if (answer === 'other') drawNotice(ANOTHER_ACCOUNT, removeNotice);
}

/** True while the signer has not confirmed a sign-out in this browser. */
export const signOutUnconfirmed = (): boolean => quietly(isSignedOut) ?? false;

/**
 * 'ended': the session was this person's, and is gone. 'other': the signer's
 * session is of an account that none of the keys belongs to, and stays. 'done':
 * it is gone, but whose it was is not said; an older signer does not look at the
 * keys, ends whoever's session it is and names nobody. False: no answer.
 */
type Answer = 'ended' | 'other' | 'done' | false;

/**
 * Send the sign-out. Touches nothing of whoever is signed in now. No app token
 * is sent: the signer knows the session by its own cookie, and would look at an
 * Authorization header first.
 *
 * `keys`: the person's, all that are known. The signer ends the session only if
 * it belongs to the account of one of them. Never leave them out if any is known:
 * the signer's own page does not write the shared cookies, so they can still name
 * one person while the signer's session is already another's. In the address, not
 * in a header: a header would make the browser ask permission first, and that can
 * be lost while the page is closing.
 */
async function askSigner(
  signerUrl: string,
  keys: readonly string[],
  asked: Asked = { at: Date.now(), ignored: false },
): Promise<Answer> {
  pending.add(asked);
  try {
    const whose = keys.length ? `?${keys.map((k) => `account=${encodeURIComponent(k)}`).join('&')}` : '';
    const res = await fetch(`${signerUrl}/api/v1/users/session/logout${whose}`, {
      method: 'POST',
      credentials: 'include',
      // Let it finish if the page closes.
      keepalive: true,
    });
    const body = keys.length
      ? ((await res.json().catch(() => null)) as { code?: unknown; account?: unknown } | null)
      : null;
    const other = res.status === 409 && body?.code === 'account_mismatch';
    if (!(res.ok || other) || asked.ignored) return false;
    // Somebody is signed in after all, and it was not asked about them.
    if (other && keys[0] === NOBODY) return false;
    quietly(clearSignedOut);
    hideNotice();
    if (other) return 'other';
    return typeof body?.account === 'string' && keys.includes(body.account) ? 'ended' : 'done';
  } catch {
    return false;
  } finally {
    pending.delete(asked);
  }
}

/** A key that no account has: ends what is left of a session that is over, and no live one. */
const NOBODY = '0'.repeat(64);

/**
 * The same when only the shared mark says whose sign-out it was. It tells no key,
 * so see first whose session the signer has now: any key of the account will do,
 * as the person may have switched to another.
 */
async function askByMark(signerUrl: string, isTheirs: IsSignedOutKey, asked: Asked): Promise<Answer> {
  const at = signedOutAt();
  // From the start: a sign-in meanwhile has to wait, or to call this off.
  pending.add(asked);
  try {
    const keys = await keysAtSigner(signerUrl);
    if (asked.ignored || signedOutAt() !== at) return false;
    const theirs = keys?.find(isTheirs);
    if (theirs || !keys) return await askSigner(signerUrl, [theirs ?? NOBODY], asked);
    quietly(clearSignedOut);
    hideNotice();
    return 'other';
  } catch {
    return false;
  } finally {
    pending.delete(asked);
  }
}

/** Of the account signed in there. Null: it says nobody is, also when it cannot tell. Throws without an answer. */
async function keysAtSigner(signerUrl: string): Promise<string[] | null> {
  const listed = (await fetchSignerKeysIfSignedIn(signerUrl)) as Array<{ id: string; pubkey?: string }> | null;
  if (!listed || listed.length) return listed && listed.map((k) => k.pubkey ?? k.id);
  // An account without keys of its own still has an identity.
  const holder = await signerSessionPubkey(signerUrl);
  if (!holder) throw new Error('the signer does not say whose session it has');
  return [holder];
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
  keys: string[];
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
  if (!named?.keys || !named.signerUrl || !named.shared) return null;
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

/** The signer refuses a request that names more, and one that names no key. */
const MAX_NAMED = 20;

/** The shown key first, then the one the browser is signed in with if it is the person's own. */
function keysToName(account: string | null | undefined, shared: string | undefined, ownKeys: readonly string[]): string[] {
  const own = shared && ownKeys.includes(shared) ? [shared] : [];
  const all = [...(account ? [account] : []), ...own, ...ownKeys];
  return [...new Set(all)].filter((k) => /^[0-9a-f]{64}$/i.test(k)).slice(0, MAX_NAMED);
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
  const answer = await askSigner(named.signerUrl, named.keys);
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
 * this person's. The signer never ends a session that is of none of these keys.
 * Without `account` nobody is named, and it ends the session whosever it is. Both
 * are hex keys; given an `account` that is none, the signer is not asked at all.
 */
export async function endSignerSession(
  signerUrl: string,
  account?: string | null,
  ownKeys: readonly string[] = [],
): Promise<boolean> {
  const shared = quietly(getSharedSession);
  const keys = keysToName(account, shared?.pubkey, ownKeys);
  const named: Named | null = shared && someoneElseSignedIn(account, ownKeys)
    ? { signerUrl, keys, shared, stamp: signedOutAt() }
    : null;
  signOuts += 1;
  if (account && !keys.length) {
    // Not a hex key (an npub, say). Asking without a name could end somebody
    // else's session, so only this page signs out, and the person is told.
    console.warn('[@cloistr/ui] endSignerSession: `account` must be a hex public key. The signer was not asked.');
    for (const fn of signOutListeners) quietly(fn);
    drawNotice(NOT_CONFIRMED, removeNotice);
    return false;
  }
  const signInsBefore = signIns;
  if (named) {
    keepNamed(named);
  } else {
    quietly(noteSignOut);
    quietly(markSignedOut);
    // The shown key, else the one that was signed in.
    const whose = keys[0] ?? shared?.pubkey;
    if (whose) quietly(() => noteSignedOutKey(whose));
    stampedHere = signedOutAt();
  }
  const marked = !named && signOutUnconfirmed();
  if (!named) {
    quietly(clearSharedSession);
    forgetPairing();
    quietly(() => sessionStorage.setItem(ASKED_KEY, '1'));
    quietly(() => sessionStorage.setItem(KEYS_KEY, JSON.stringify(keys)));
  }
  for (const fn of signOutListeners) quietly(fn);

  const asked = named
    ? askByName(named)
    : askSigner(signerUrl, keys).then((answer) => {
        // Not this person's, as far as the page knows. It may be: signed in here
        // with an extension, and at the signer with a key this page has not seen.
        if (answer === 'other' && signIns === signInsBefore) drawNotice(ANOTHER_ACCOUNT, removeNotice);
        return !!answer;
      });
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
  return askAgain(signerUrl, unconfirmedKeys()).then(Boolean);
}

/** Whose sign-out it was: all their keys if it was made in this tab, else what the shared mark tells. */
function unconfirmedKeys(): string[] | IsSignedOutKey {
  const keys = quietly(() => JSON.parse(sessionStorage.getItem(KEYS_KEY) ?? '[]') as unknown);
  const here = Array.isArray(keys) ? keys.filter((k) => typeof k === 'string') : [];
  const marked = quietly(signedOutKey);
  // Another person's sign-out, in another tab, may have come after this tab's.
  if (here.length && (!marked || here.some(marked))) return here;
  return marked ?? [];
}

function askAgain(signerUrl: string, whose: readonly string[] | IsSignedOutKey): Promise<Answer> {
  if (!signOutUnconfirmed()) return Promise.resolve('done');
  if (retrying) return retrying;
  // Without a name it could end the session of somebody who has signed in since.
  // The mark stays: no app restores a session by itself, and a sign-in clears it.
  if (typeof whose !== 'function' && !whose.length) return Promise.resolve(false);
  quietly(markSignedOut); // some browsers drop script-set cookies after a week
  const asked: Asked = { at: Date.now(), ignored: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      asked.ignored = true;
      resolve(false);
    }, SIGN_OUT_LIMIT_MS);
  });
  const answer = typeof whose === 'function' ? askByMark(signerUrl, whose, asked) : askSigner(signerUrl, whose, asked);
  retrying = Promise.race([answer, limit]).finally(() => {
    clearTimeout(timer);
    retrying = null;
  });
  return retrying;
}

/** Is a sign-out on its way that a sign-in now would run into? */
export function signOutUnderWay(): boolean {
  // Either way: a clock may have been set back meanwhile.
  const recent = (at: number) => Math.abs(Date.now() - at) < SIGN_IN_WAIT_MS;
  if ([...pending].some((asked) => recent(asked.at))) return true;
  // In another tab: all it shares is when it was, and that it is not confirmed.
  const stamp = quietly(signedOutAt) ?? 0;
  return signOutUnconfirmed() && stamp !== stampedHere && recent(stamp);
}

/**
 * Credentials are about to be sent to the signer. Let a sign-out under way end
 * first: its late answer would remove the NEW session's cookie. At most
 * SIGN_IN_WAIT_MS after it was sent.
 */
export async function signOutsEnded(): Promise<void> {
  const until = Date.now() + SIGN_IN_WAIT_MS;
  while (signOutUnderWay() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** The signer accepted credentials: its old session in this browser is replaced. */
export function signerSessionReplaced(): void {
  signIns += 1;
  for (const asked of pending) asked.ignored = true;
  quietly(clearSignedOut);
  hideNotice();
}

/**
 * A sign-in that does not use the signer's session: an extension or a bunker. An
 * unconfirmed sign-out stays unconfirmed, so ask the signer again.
 */
export function signedInWithoutSignerSession(signerUrl: string): void {
  signIns += 1;
  const whose = unconfirmedKeys();
  hideNotice();
  void askAgain(signerUrl, whose);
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

/** Test seam: forget the requests under way, as a new page would. */
export function __resetSignOuts(): void {
  pending.clear();
  retrying = null;
  stampedHere = 0;
}
