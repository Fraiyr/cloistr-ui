import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { saveBeforeIdentityChange, setLeaving } from '../lib/beforeIdentityChange.js';

interface Props {
  /** Whose page this is, or null while nobody is signed in. */
  person: string | null;
  /** Start the children anew for someone else (remountOnIdentityChange). */
  remount: boolean;
  children?: ReactNode;
}

/**
 * Between an auth provider and the app. When one person REPLACES another, also
 * after a sign-out in between, the app can save, and with `remount` its content
 * starts anew: no state of the first person is left in it. Not on a first
 * sign-in, and not when the same person signs in again.
 */
export function IdentityBoundary({ person, remount, children }: Props) {
  const [held, setHeld] = useState({ person, round: 0 });
  // During render, not in an effect: the first person's content is then gone in
  // the same step, and never runs with the second person's signer.
  if (person && person !== held.person) {
    if (remount && held.person) setLeaving({ from: held.person, to: person });
    setHeld({ person, round: held.person && remount ? held.round + 1 : held.round });
  }

  const before = useRef(held.person);
  useLayoutEffect(() => {
    // The content that went has saved as it did.
    setLeaving(null);
    const from = before.current;
    before.current = held.person;
    if (!remount && from && held.person && from !== held.person) {
      void saveBeforeIdentityChange({ from, to: held.person });
    }
  }, [held, remount]);

  return <Fragment key={held.round}>{children}</Fragment>;
}
