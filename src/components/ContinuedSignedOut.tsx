/**
 * "Continue signed out" on the "Signing you in" view.
 *
 * From then on the page belongs to someone who is signed out, perhaps not the
 * person whose session this browser holds. So a restore that still succeeds must
 * not take the page over: what is being typed could be saved into that person's
 * account. It is held, and the page says who is signed in and offers a reload.
 *
 * The same when the app was shown because the wait had reached its limit, once
 * the person has done something there. Until then a late restore signs them in,
 * which is what someone still waiting wants.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNip05 } from '../lib/nip05.js';

export interface HeldAccount {
  pubkey: string;
  name?: string;
}

export interface ContinuedSignedOut {
  /** The person went on signed out, and has not signed in since. */
  chosen: () => boolean;
  choose: () => void;
  /** The app is shown signed out from now: the first thing done there chooses. */
  chooseOnUse: () => void;
  /** A sign-in or "Try again": the choice no longer applies. */
  reset: () => void;
  /** Asked before the page is connected as `account`. True: do not. */
  hold: (account: HeldAccount) => boolean;
  /** Say who is signed in, on a page that has just let go of somebody else. */
  offer: (account: HeldAccount) => void;
  /** Who was held, for the notice. */
  held: HeldAccount | null;
  dismiss: () => void;
}

/** Typing, not moving about: arrows, Tab, space (scrolls) and shortcuts do not count. */
function types(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey) return false;
  return (e.key.length === 1 && e.key !== ' ') || ['Enter', 'Backspace', 'Delete'].includes(e.key);
}
/** `input` also covers on-screen keyboards, dictation and a space in a field. */
const USES = ['keydown', 'input', 'click', 'paste', 'drop'] as const;

export function useContinuedSignedOut(): ContinuedSignedOut {
  const choice = useRef(false);
  const [held, setHeld] = useState<HeldAccount | null>(null);
  const stopWatching = useRef(() => {});
  useEffect(() => () => stopWatching.current(), []);
  const chosen = useCallback(() => choice.current, []);
  const choose = useCallback(() => {
    choice.current = true;
    stopWatching.current();
  }, []);
  const chooseOnUse = useCallback(() => {
    stopWatching.current();
    const used = (e: Event) => {
      // The app's own script (el.click(), dispatchEvent) is not the person.
      if (!e.isTrusted) return;
      if (e.type !== 'keydown' || types(e as KeyboardEvent)) choose();
    };
    // Capture: the app may stop the event.
    for (const type of USES) document.addEventListener(type, used, true);
    stopWatching.current = () => {
      for (const type of USES) document.removeEventListener(type, used, true);
      stopWatching.current = () => {};
    };
  }, [choose]);
  const reset = useCallback(() => {
    choice.current = false;
    stopWatching.current();
    setHeld(null);
  }, []);
  const hold = useCallback((account: HeldAccount) => {
    if (choice.current) setHeld(account);
    return choice.current;
  }, []);
  const dismiss = useCallback(() => setHeld(null), []);
  return useMemo(
    () => ({ chosen, choose, chooseOnUse, reset, hold, offer: setHeld, held, dismiss }),
    [chosen, choose, chooseOnUse, reset, hold, held, dismiss],
  );
}

export function StillSignedInNotice({
  account,
  signerUrl,
  onDismiss,
}: {
  account: HeldAccount;
  signerUrl: string;
  onDismiss: () => void;
}) {
  const address = useNip05(account.pubkey, account.name, signerUrl);
  const who = address ?? account.name ?? `${account.pubkey.slice(0, 16)}…`;
  return (
    <div className="cloistr-signout-notice" role="status">
      <p>You are signed in as {who}. Reload the page to use that account.</p>
      <button type="button" className="cloistr-btn cloistr-btn-primary" onClick={() => window.location.reload()}>
        Reload
      </button>
      <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
