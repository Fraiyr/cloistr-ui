/**
 * An extension sign-in kept across a page load, without asking the extension.
 * What it may and may not do is enforced by the signer itself: see
 * RememberedNip07Signer in @cloistr/auth 2.1.
 */
import { useCallback, useState } from 'react';
import * as auth from '@cloistr/auth';
import type { SignerInterface } from '../auth/index.js';

export interface RememberedExtension extends SignerInterface {
  readonly awake: boolean;
  readonly whenAwake: Promise<void>;
  wake(): Promise<void>;
  onNeedsClick(listener: () => void): () => void;
}

/** Null with an older @cloistr/auth. Looked up, not imported: that would break an app's build. */
export function rememberExtension(pubkey: string): RememberedExtension | null {
  const { rememberNip07 } = auth as { rememberNip07?: (pubkey: string) => RememberedExtension };
  if (!rememberNip07) {
    console.warn('[@cloistr/ui] rememberExtension needs @cloistr/auth 2.1 or later.');
    return null;
  }
  return rememberNip07(pubkey);
}

/**
 * The remembered extension a page shows, and what that very one has done. One
 * shown before it may still answer, or ask for a click, and that says nothing
 * about the person shown now.
 */
export function useRememberedExtension() {
  const [extension, setExtension] = useState<RememberedExtension | null>(null);
  const [needed] = useState(() => new WeakSet<RememberedExtension>());
  const [, renderAgain] = useState(0);

  const remember = useCallback((next: RememberedExtension) => {
    // Before the app can see it: it may need a signature as it first renders.
    next.onNeedsClick(() => {
      needed.add(next);
      renderAgain((n) => n + 1);
    });
    void next.whenAwake.then(() => renderAgain((n) => n + 1));
    setExtension(next);
  }, [needed]);

  return {
    extension,
    /** It has not answered since the page was loaded: show nothing private. */
    asleep: extension !== null && !extension.awake,
    /** Something was refused for want of a click. */
    needed: extension !== null && needed.has(extension),
    remember,
  };
}
