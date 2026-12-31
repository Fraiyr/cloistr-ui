/**
 * "Continue signed out" on the "Signing you in" view.
 *
 * From then on the page belongs to someone who is signed out, perhaps not the
 * person whose session this browser holds. So a restore that still succeeds must
 * not take the page over: what is being typed could be saved into that person's
 * account. It is held, and the page says who is signed in and offers a reload.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { useNip05 } from '../lib/nip05.js';

export interface HeldAccount {
  pubkey: string;
  name?: string;
}

export interface ContinuedSignedOut {
  /** The person chose to go on signed out, and has not signed in since. */
  chosen: () => boolean;
  choose: () => void;
  /** A sign-in or "Try again": the choice no longer applies. */
  reset: () => void;
  /** Asked before the page is connected as `account`. True: do not. */
  hold: (account: HeldAccount) => boolean;
  /** Who was held, for the notice. */
  held: HeldAccount | null;
  dismiss: () => void;
}

export function useContinuedSignedOut(): ContinuedSignedOut {
  const choice = useRef(false);
  const [held, setHeld] = useState<HeldAccount | null>(null);
  const chosen = useCallback(() => choice.current, []);
  const choose = useCallback(() => {
    choice.current = true;
  }, []);
  const reset = useCallback(() => {
    choice.current = false;
    setHeld(null);
  }, []);
  const hold = useCallback((account: HeldAccount) => {
    if (choice.current) setHeld(account);
    return choice.current;
  }, []);
  const dismiss = useCallback(() => setHeld(null), []);
  return useMemo(
    () => ({ chosen, choose, reset, hold, held, dismiss }),
    [chosen, choose, reset, hold, held, dismiss],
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
