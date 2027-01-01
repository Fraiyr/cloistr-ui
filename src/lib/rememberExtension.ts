/**
 * An extension sign-in kept across a page load, without asking the extension.
 * What it may and may not do is enforced by the signer itself: see
 * RememberedNip07Signer in @cloistr/auth 2.1.
 */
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
