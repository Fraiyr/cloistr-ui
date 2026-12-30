/**
 * A sign-out in one Cloistr app must show in the others that are open. Pages on
 * different hosts share only cookies, so an open page looks: at once where the
 * browser reports cookie changes, when it becomes visible or gets focus, and
 * every few seconds while visible.
 */
import { signedOutAt } from './session.js';

export const LOOK_EVERY_MS = 5_000;

/** Run `look` whenever the shared cookies may have changed. Returns stop. */
export function whenSessionMayHaveChanged(look: () => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const visible = () => document.visibilityState !== 'hidden';
  const ifVisible = () => {
    if (visible()) look();
  };
  const store = (window as unknown as { cookieStore?: EventTarget }).cookieStore;
  const timer = setInterval(ifVisible, LOOK_EVERY_MS);
  document.addEventListener('visibilitychange', ifVisible);
  window.addEventListener('focus', look);
  window.addEventListener('pageshow', look);
  store?.addEventListener?.('change', look);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', ifVisible);
    window.removeEventListener('focus', look);
    window.removeEventListener('pageshow', look);
    store?.removeEventListener?.('change', look);
  };
}

/**
 * For an app that keeps its own login (its own token): calls `signOutHere` when
 * someone has signed out, in any app, after that login was saved. `savedAt`
 * answers when that was, or null while nobody is signed in. Looks at once, so
 * it also covers a sign-out made while the app was closed. Do not ask the
 * signer again in `signOutHere`, and leave unsent drafts alone.
 */
export function onSignedOutElsewhere(savedAt: () => number | null, signOutHere: () => void): () => void {
  const look = () => {
    const at = savedAt();
    if (at !== null && signedOutAt() > at) signOutHere();
  };
  look();
  return whenSessionMayHaveChanged(look);
}
