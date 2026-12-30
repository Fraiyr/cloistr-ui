import { signedOutAt } from './session.js';

/** When this browser signed in to the app token it holds (BackendAuthProvider). */
const KEY = 'token_signed_in';
/** Enough to tell tokens apart without keeping a second copy. */
const mark = (token: string): string => token.slice(-16);

function read(): { mark: string; at: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { mark?: string; at?: number } | null;
    return v && typeof v.mark === 'string' && typeof v.at === 'number' ? { mark: v.mark, at: v.at } : null;
  } catch {
    return null;
  }
}

/**
 * A new sign-in is later than any sign-out before it, also one stamped by a
 * page whose clock ran ahead: that must not end it.
 */
export function noteTokenSaved(token: string, at = Math.max(Date.now(), signedOutAt() + 1)): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ mark: mark(token), at }));
  } catch {
    // Storage is blocked: then the token was not kept either.
  }
}

/**
 * A token seen for the first time counts from now: an older version or the
 * app's own code saved it without saying when.
 */
export function tokenSavedAt(token: string): number {
  const known = read();
  if (known?.mark === mark(token)) return known.at;
  const at = Date.now();
  noteTokenSaved(token, at);
  return at;
}

/** A renewed token is the same sign-in: it keeps the older one's time. */
export function noteTokenRenewed(from: string, to: string): void {
  noteTokenSaved(to, tokenSavedAt(from));
}

export function forgetTokenAge(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}
